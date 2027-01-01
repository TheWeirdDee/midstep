import { createHmac, randomBytes } from 'node:crypto';
import type { FastifyInstance, InjectOptions } from 'fastify';
import { connect, type Client } from 'virtax';
import { control, type Control, type FakeExec, type FakeRan } from 'virtax/testing';
import { BROKER_HEADERS, brokerSigningInput, type CheckpointResponse } from '@midstep/contract';
import { buildServer } from '../src/api/server.ts';
import type { Identity, IdentityProvider } from '../src/auth/identity.ts';
import { loadConfig, type Config } from '../src/config.ts';
import { openDatabase, type Db } from '../src/db/open.ts';
import { CAPABILITIES, type CapabilityKey } from '../src/domain/capabilities.ts';
import { sha256, type Clock } from '../src/domain/core.ts';
import type { JobRow, PointRow, StepRow } from '../src/domain/rows.ts';
import {
  GitHubError,
  type CheckRunInput,
  type Commit,
  type GitHubApi,
  type Grant,
  type Installation,
  type Position,
  type RepoRef,
  type WorkflowRun,
} from '../src/github/client.ts';
import { PERMISSIONS } from '../src/github/app-setup.ts';
import type { WorkflowJob } from '../src/github/webhook.ts';
import { Runtime } from '../src/runtime.ts';
import type { VirtaxPort } from '../src/virtax/port.ts';
import { sdkPort } from '../src/virtax/sdk.ts';
import { unavailablePort } from '../src/virtax/unavailable.ts';
import type { PretendSteps } from './pretend-steps.ts';

export const SECRET = {
  webhook: 'test-only-webhook-secret-0000000000000',
  broker: 'test-only-broker-secret-00000000000000',
};
export const OWNER = 4242;
export const REPO = { id: 1001, installation: 77, name: 'owner/fixture' };
export const SHA = 'a'.repeat(40);
/** What GitHub says of the repository to somebody who administers it. */
export const GRANT: Grant = {
  githubRepoId: REPO.id,
  installationId: REPO.installation,
  fullName: REPO.name,
  defaultBranch: 'main',
  private: false,
};

export class TestClock implements Clock {
  #offset = 0;
  now(): number {
    return Date.now() + this.#offset;
  }
  monotonic(): number {
    return performance.now() + this.#offset;
  }
  advance(ms: number): void {
    this.#offset += ms;
  }
}

/** GitHub as far as the controller can see it. It records what it was asked for and answers from fields a test sets. */
export class FakeGitHub implements GitHubApi {
  run_: WorkflowRun = {
    id: 1,
    path: '.github/workflows/ci.yml',
    event: 'workflow_dispatch',
    headBranch: 'main',
    headRepositoryId: REPO.id,
    headSha: SHA,
  };
  readonly runners: string[] = [];
  readonly checks: { id: number | null; check: CheckRunInput }[] = [];
  readonly jobs = new Map<number, { status: string; job: WorkflowJob }>();
  diffText = '';
  /** Where one commit or branch stands, seen from another. By default everything is in its place. */
  position_: (base: string, head: string) => Position = () => 'ahead';
  failure: GitHubError | null = null;
  readonly files = new Map<string, string>();
  commits_: Commit[] = [];
  installation_: Installation | null = {
    id: REPO.installation,
    permissions: PERMISSIONS,
    events: ['workflow_job', 'check_run'],
    suspended: false,
  };
  /** Repositories by number, where one is not the usual. */
  readonly names = new Map<number, string>();
  #next = 500;

  #ok<T>(value: T): Promise<T> {
    return this.failure === null ? Promise.resolve(value) : Promise.reject(this.failure);
  }
  repository(repo: RepoRef) {
    return this.#ok({ id: repo.githubRepoId, fullName: this.names.get(repo.githubRepoId) ?? REPO.name });
  }
  run(_repo: RepoRef, id: number) {
    return this.#ok({ ...this.run_, id });
  }
  job(_repo: RepoRef, id: number) {
    const found = this.jobs.get(id);
    return this.failure === null && found === undefined ? Promise.reject(new GitHubError(404, null)) : this.#ok(found!);
  }
  jitConfig(_repo: RepoRef, runner: { name: string }) {
    this.runners.push(runner.name);
    return this.#ok({ runnerId: this.#next++, encoded: 'dGVzdC1vbmx5LWppdA==' });
  }
  removeRunner() {
    return this.#ok(undefined);
  }
  putCheckRun(_repo: RepoRef, id: number | null, check: CheckRunInput) {
    if (this.failure === null) this.checks.push({ id, check });
    return this.#ok(id ?? this.#next++);
  }
  diff() {
    return this.#ok(this.diffText);
  }
  position(_repo: RepoRef, base: string, head: string) {
    return this.#ok(this.position_(base, head));
  }
  commits() {
    return this.#ok(this.commits_);
  }
  folder(_repo: RepoRef, path: string, ref: string) {
    const names = [...this.files.keys()].flatMap((file) => (file.startsWith(`${path}/`) ? [file.slice(path.length + 1)] : []));
    return this.#ok(ref !== 'main' || (path !== '' && names.length === 0) ? null : names);
  }
  file(_repo: RepoRef, path: string, ref: string) {
    return this.#ok(ref === 'main' ? (this.files.get(path) ?? null) : null);
  }
  app() {
    return this.#ok({ name: 'Midstep test', installUrl: 'https://github.com/apps/midstep-test/installations/new' });
  }
  installation(): Promise<Installation | null> {
    return this.#ok(this.installation_);
  }
  installed() {
    return this.#ok([GRANT]);
  }
}

export class FakeIdentity implements IdentityProvider {
  who: Identity = { githubUserId: OWNER, login: 'owner', repositories: [GRANT] };
  readonly exchanged: { code: string; verifier: string }[] = [];
  authorizeUrl(input: { state: string; challenge: string }): string {
    return `https://github.example/authorize?state=${input.state}&code_challenge=${input.challenge}`;
  }
  async exchange(input: { code: string; verifier: string }): Promise<Identity> {
    this.exchanged.push(input);
    return this.who;
  }
}

export interface Options {
  readonly env?: Record<string, string>;
  readonly control?: Parameters<typeof control>[0];
  /** Which capabilities to pretend a live run has proved. Only a test can say so by hand. */
  readonly proven?: 'all' | 'none' | readonly CapabilityKey[];
  readonly connected?: boolean;
  readonly database?: string;
  readonly wrapPort?: (port: VirtaxPort) => VirtaxPort;
  /** What happens in a machine in which a step is tracked, and in the copies that are taken of it meanwhile. */
  readonly steps?: PretendSteps;
}

const text = new TextDecoder();

export class Harness {
  readonly clock = new TestClock();
  readonly github = new FakeGitHub();
  readonly identity = new FakeIdentity();
  readonly execs: FakeExec[] = [];
  /** What the replay helper reports, one entry for each attempt, and then `exit 1`. */
  readonly replayResults: { exit: number; timeout?: boolean; output?: string }[] = [];
  onExec: ((exec: FakeExec) => { output?: string; errors?: string; code?: number } | undefined) | null = null;
  cluster!: Control;
  client!: Client;
  db!: Db;
  config!: Config;
  port!: VirtaxPort;
  runtime!: Runtime;
  app!: FastifyInstance;
  cookie = '';
  csrf = '';
  /** The job that GitHub's events are about. */
  githubJob = 9001;
  #delivery = 0;
  readonly #options: Options;

  private constructor(options: Options) {
    this.#options = options;
  }

  static async start(options: Options = {}): Promise<Harness> {
    const h = new Harness(options);
    h.config = loadConfig({
      NODE_ENV: 'test',
      LIVE_INFRA_APPROVED: 'true',
      LIVE_INFRA_TARGET: 'api.virtax.example',
      VIRTAX_API: 'api.virtax.example',
      VIRTAX_API_KEY: 'test-only',
      MIDSTEP_NAMESPACE: 'midstep-test',
      MIDSTEP_RUNNER_IMAGE: 'registry.example/midstep/runner:test',
      MIDSTEP_BROKER_SECRET: SECRET.broker,
      GITHUB_WEBHOOK_SECRET: SECRET.webhook,
      GITHUB_APP_ID: '1',
      GITHUB_APP_PRIVATE_KEY_FILE: 'unused-in-tests',
      GITHUB_OAUTH_CLIENT_ID: 'client',
      GITHUB_OAUTH_CLIENT_SECRET: 'test-only',
      MIDSTEP_OWNER_GITHUB_IDS: String(OWNER),
      MIDSTEP_WEB_DIST: 'does/not/exist',
      MIDSTEP_RESULTS_DIR: 'does/not/exist',
      ...options.env,
    });
    h.cluster = await control({ exec: (exec) => h.#exec(exec), ...options.control });
    h.client = await connect({ endpoint: 'api.virtax.example', apiKey: 'test-only' });
    const real =
      options.connected === false
        ? unavailablePort({ code: 'infra_not_approved', message: 'not approved' })
        : sdkPort(h.client, h.config.infra.namespace);
    const carrying = options.steps?.carry(real) ?? real;
    h.port = options.wrapPort?.(carrying) ?? carrying;
    h.db = openDatabase(options.database ?? ':memory:');
    await h.boot();
    return h;
  }

  /** Builds a controller on the same database and cluster, which is what a restart is. */
  async boot(): Promise<void> {
    const { steps } = this.#options;
    const onset = steps === undefined ? {} : { pause: steps.pause };
    this.runtime = new Runtime({ db: this.db, config: this.config, clock: this.clock, port: this.port, github: this.github, onset });
    this.app = await buildServer({ runtime: this.runtime, identity: this.identity });
    if (this.#options.connected !== false) {
      await this.runtime.capabilities.refresh();
      const proven = this.#options.proven ?? 'all';
      const keys = proven === 'all' ? (Object.keys(CAPABILITIES) as CapabilityKey[]) : proven === 'none' ? [] : proven;
      for (const key of keys) this.runtime.capabilities.record(key, 'live_verified', 'set by a test');
    }
  }

  /** The process is gone without a chance to tidy up. Its leader lease runs out. */
  async crash(): Promise<void> {
    await this.app.close();
    this.clock.advance(20_000);
    await this.boot();
  }

  async stop(): Promise<void> {
    await this.app.close();
    this.runtime.replays.abortAll();
    this.runtime.inspections.abortAll();
    this.runtime.onset.abortAll();
    await this.runtime.idle();
    await this.client.close();
    await this.cluster.close();
    this.db.close();
  }

  #exec(exec: FakeExec): FakeRan | Promise<FakeRan> {
    this.execs.push(exec);
    const custom = this.onExec?.(exec);
    if (custom !== undefined) return { code: 0, ...custom };
    const tracked = this.#options.steps?.exec(exec.machine, exec.command);
    if (tracked !== undefined) return tracked;
    const name = exec.command[0]?.split('/').at(-1);
    if (name === 'midstep-replay') {
      const result = this.replayResults.shift() ?? { exit: 1 };
      return {
        output: result.output ?? 'step output\n',
        errors: `\nmidstep-replay-result exit=${result.exit} ms=12 timeout=${result.timeout === true ? 1 : 0}\n`,
        code: 0,
      };
    }
    if (name === 'midstep-probe') return { output: `answer to ${exec.command[1]}\n`, code: 0 };
    return { code: 0 };
  }

  commands(): string[] {
    return this.execs.map((e) => e.command.map((part) => part.split('/').at(-1)).join(' '));
  }

  /** Scheduler rounds until everything they started has ended. */
  async rounds(count = 4): Promise<void> {
    for (let i = 0; i < count; i += 1) {
      await this.runtime.tick();
      await this.runtime.idle();
    }
  }

  async signIn(): Promise<void> {
    const begin = await this.app.inject({ url: '/auth/github/start' });
    const state = new URL(begin.headers.location as string).searchParams.get('state')!;
    const pending = begin.cookies.map((c) => `${c.name}=${c.value}`).join('; ');
    const done = await this.app.inject({ url: `/auth/github/callback?code=ok&state=${state}`, headers: { cookie: pending } });
    const session = done.cookies.find((c) => c.value !== '');
    if (session === undefined) throw new Error(`sign-in failed: ${done.headers.location}`);
    this.cookie = `${session.name}=${session.value}`;
    this.csrf = (await this.app.inject({ url: '/api/me', headers: { cookie: this.cookie } })).json<{ csrfToken: string }>().csrfToken;
  }

  async get(url: string) {
    return this.app.inject({ url, headers: { cookie: this.cookie } });
  }

  write(method: 'POST' | 'PATCH' | 'DELETE', url: string, body?: unknown, headers: Record<string, string> = {}) {
    const options: InjectOptions = {
      method,
      url,
      headers: {
        cookie: this.cookie,
        origin: this.config.publicOrigin,
        'x-midstep-csrf': this.csrf,
        'idempotency-key': randomBytes(8).toString('hex'),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...headers,
      },
      ...(body === undefined ? {} : { payload: JSON.stringify(body) }),
    };
    return this.app.inject(options);
  }

  async enroll(overrides: Record<string, unknown> = {}) {
    if (this.cookie === '') await this.signIn();
    const response = await this.write('POST', '/api/repos', {
      githubRepoId: REPO.id,
      trustedRef: 'refs/heads/main',
      trustedWorkflow: '.github/workflows/ci.yml',
      confirmsNoSecrets: true,
      ...overrides,
    });
    if (response.statusCode !== 201) throw new Error(response.body);
    return response.json<{ id: string; policyVersion: number }>();
  }

  workflowJob(overrides: Partial<WorkflowJob> = {}): WorkflowJob {
    return {
      id: this.githubJob,
      run_id: 8001,
      run_attempt: 1,
      name: 'test',
      head_sha: SHA,
      head_branch: 'main',
      html_url: 'https://github.example/run/8001',
      labels: ['self-hosted', 'midstep'],
      runner_id: null,
      runner_name: null,
      conclusion: null,
      steps: [],
      ...overrides,
    };
  }

  webhook(event: string, payload: object, options: { delivery?: string; signature?: string } = {}) {
    const body = JSON.stringify({
      repository: { id: REPO.id, full_name: REPO.name },
      installation: { id: REPO.installation },
      sender: { id: OWNER },
      ...payload,
    });
    return this.app.inject({
      method: 'POST',
      url: '/webhooks/github',
      headers: {
        'content-type': 'application/json',
        'x-github-event': event,
        'x-github-delivery': options.delivery ?? `delivery-${(this.#delivery += 1)}`,
        'x-hub-signature-256': options.signature ?? `sha256=${createHmac('sha256', SECRET.webhook).update(body).digest('hex')}`,
      },
      payload: body,
    });
  }

  async broker(path: string, body: object, tamper: { timestamp?: string; nonce?: string; secret?: string; sentBody?: string } = {}) {
    const payload = JSON.stringify(body);
    const timestamp = tamper.timestamp ?? String(this.clock.now());
    const nonce = tamper.nonce ?? randomBytes(18).toString('base64url');
    const signature = createHmac('sha256', tamper.secret ?? SECRET.broker)
      .update(brokerSigningInput({ timestamp, nonce, method: 'POST', path, bodySha256: sha256(payload) }))
      .digest('hex');
    return this.app.inject({
      method: 'POST',
      url: path,
      headers: {
        'content-type': 'application/json',
        [BROKER_HEADERS.timestamp]: timestamp,
        [BROKER_HEADERS.nonce]: nonce,
        [BROKER_HEADERS.signature]: signature,
      },
      payload: tamper.sentBody ?? payload,
    });
  }

  async ask(fields: Record<string, unknown>): Promise<CheckpointResponse> {
    const response = await this.broker('/internal/checkpoint', { labelRole: 'original', ...fields });
    if (response.statusCode !== 200) throw new Error(response.body);
    return response.json<CheckpointResponse>();
  }

  job(): JobRow {
    return this.db.prepare('SELECT * FROM jobs ORDER BY rowid DESC LIMIT 1').get() as JobRow;
  }
  steps(): StepRow[] {
    return this.db.prepare(`SELECT * FROM steps WHERE coverage = 'observed' ORDER BY ordinal`).all() as StepRow[];
  }
  points(): PointRow[] {
    return this.db.prepare('SELECT * FROM points ORDER BY rowid').all() as PointRow[];
  }
  count(sql: string): number {
    return (this.db.prepare(sql).get() as { n: number }).n;
  }

  /** From a queued event to a runner that GitHub says has the job. */
  async running(repo: Record<string, unknown> = {}): Promise<{ machine: string; job: JobRow }> {
    await this.enroll(repo);
    return this.begin();
  }

  async begin(): Promise<{ machine: string; job: JobRow }> {
    await this.webhook('workflow_job', { action: 'queued', workflow_job: this.workflowJob() });
    await this.rounds(2);
    const { runner_name } = this.job();
    await this.webhook('workflow_job', {
      action: 'in_progress',
      workflow_job: this.workflowJob({ runner_name, runner_id: 500 }),
    });
    await this.rounds(1);
    const job = this.job();
    if (job.state !== 'running' || job.machine_id === null) throw new Error(`the job is ${job.state} (${job.error_code})`);
    return { machine: job.machine_id, job };
  }

  /** One question-and-answer exchange as the step shell has it. Gives back the last answer. */
  async barrier(
    machine: string,
    kind: 'pre' | 'failure',
    ordinal: number,
    nonce: string,
  ): Promise<{ verdict: string; barrier: string | undefined }> {
    const asked = await this.ask({ op: 'register', machine, kind, ordinal, nonce, scriptSha256: 'b'.repeat(64), shimVersion: '1' });
    if (asked.barrier === undefined) return { verdict: asked.verdict, barrier: undefined };
    let { verdict } = await this.ask({ op: 'arm', machine, barrier: asked.barrier, nonce });
    // One round is enough for a point. Making room for it first takes another.
    for (let polls = 0; verdict === 'wait' && polls < 3; polls += 1) {
      await this.rounds(1);
      ({ verdict } = await this.ask({ op: 'poll', machine, barrier: asked.barrier, nonce }));
    }
    return { verdict, barrier: asked.barrier };
  }

  async step(machine: string, ordinal: number, exitCode: number): Promise<string[]> {
    const nonce = `nonce-${String(ordinal).padStart(16, '0')}`;
    const verdicts = [(await this.barrier(machine, 'pre', ordinal, nonce)).verdict];
    verdicts.push((await this.ask({ op: 'finish', machine, ordinal, nonce, exitCode, durationMs: 40 })).verdict);
    if (exitCode !== 0) verdicts.push((await this.barrier(machine, 'failure', ordinal, nonce)).verdict);
    return verdicts;
  }

  completed(conclusion: string, steps: WorkflowJob['steps'] = []) {
    return this.webhook('workflow_job', {
      action: 'completed',
      workflow_job: this.workflowJob({ conclusion, runner_name: this.job().runner_name, runner_id: 500, steps }),
    });
  }

  /** A job whose second step failed, with its machine already gone. */
  async failedJob(repo: Record<string, unknown> = {}): Promise<{ job: JobRow; failed: StepRow }> {
    const { machine } = await this.running(repo);
    await this.step(machine, 1, 0);
    await this.step(machine, 2, 1);
    await this.completed('failure');
    await this.rounds();
    return { job: this.job(), failed: this.steps()[1]! };
  }

  static text(bytes: Uint8Array): string {
    return text.decode(bytes);
  }
}

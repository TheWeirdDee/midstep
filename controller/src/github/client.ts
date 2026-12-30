import { createSign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { z } from 'zod';
import type { Clock } from '../domain/core.ts';
import { workflowJob, type WorkflowJob } from './webhook.ts';

export const GITHUB_API_VERSION = '2026-03-10';

export interface WorkflowRun {
  readonly id: number;
  readonly path: string;
  readonly event: string;
  readonly headBranch: string | null;
  readonly headRepositoryId: number | null;
  readonly headSha: string;
}
export interface RepoRef {
  readonly fullName: string;
  readonly githubRepoId: number;
  readonly installationId: number;
}
/** A repository that the App is installed on, as GitHub lists it. */
export interface Grant {
  readonly githubRepoId: number;
  readonly installationId: number;
  readonly fullName: string;
  readonly defaultBranch: string;
  readonly private: boolean;
}
/** What an installation of the App may do on a repository. */
export interface Installation {
  readonly id: number;
  readonly permissions: Readonly<Record<string, string>>;
  readonly events: readonly string[];
  readonly suspended: boolean;
}
export interface Commit {
  readonly sha: string;
  readonly message: string;
  readonly author: string;
  readonly at: string;
}
export interface CheckRunInput {
  readonly headSha: string;
  readonly externalId: string;
  readonly detailsUrl: string;
  readonly title: string;
  readonly summary: string;
  readonly actions: readonly { label: string; description: string; identifier: string }[];
}

/** The GitHub calls Midstep makes, each with the narrowest token that can make it. */
export interface GitHubApi {
  /** Fails unless the installation really covers this repository, because the token itself is asked for by its id. */
  repository(repo: RepoRef): Promise<{ id: number; fullName: string }>;
  run(repo: RepoRef, runId: number): Promise<WorkflowRun>;
  job(repo: RepoRef, jobId: number): Promise<{ status: string; job: WorkflowJob }>;
  jitConfig(repo: RepoRef, runner: { name: string; labels: readonly string[] }): Promise<{ runnerId: number; encoded: string }>;
  removeRunner(repo: RepoRef, runnerId: number): Promise<void>;
  putCheckRun(repo: RepoRef, checkRunId: number | null, check: CheckRunInput): Promise<number>;
  /** What `head` has that `base` has not. Empty when `head` is the older one, which does not mean that they are the same. */
  diff(repo: RepoRef, base: string, head: string): Promise<string>;
  /** Where `head` stands, seen from `base`. Either can be a commit or a branch. */
  position(repo: RepoRef, base: string, head: string): Promise<Position>;
  /** The last commits of a branch, newest first. */
  commits(repo: RepoRef, branch: string, count: number): Promise<Commit[]>;
  /** The names in a folder, or null when there is no such folder or branch. */
  folder(repo: RepoRef, path: string, ref: string): Promise<string[] | null>;
  /** The text of a file, or null when there is none. */
  file(repo: RepoRef, path: string, ref: string): Promise<string | null>;
  /** The App itself: what it is called, and where it can be installed. */
  app(): Promise<{ name: string; installUrl: string }>;
  /** How the App stands on a repository now, whatever was written down when it was enrolled. Null when it is not installed. */
  installation(fullName: string): Promise<Installation | null>;
  /** Every repository that the App is installed on. This is for whoever runs the App, and for nobody else. */
  installed(): Promise<Grant[]>;
}
/** `ahead`: it contains the other one. `diverged`: each has commits that the other has not. */
export type Position = (typeof POSITIONS)[number];
const POSITIONS = ['ahead', 'behind', 'identical', 'diverged'] as const;

export class GitHubError extends Error {
  readonly status: number;
  readonly retryAfterMs: number | null;
  constructor(status: number, retryAfterMs: number | null) {
    super(`GitHub answered ${status}`);
    this.name = 'GitHubError';
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
  get retryable(): boolean {
    return this.status === 0 || this.status === 429 || this.status >= 500 || this.retryAfterMs !== null;
  }
}

type Permissions = Readonly<Record<string, 'read' | 'write'>>;
const MAX_DIFF = 512 * 1024;
const MAX_FILE = 256 * 1024;
const JSON_TYPE = 'application/vnd.github+json';
/** Somebody with more than this has to name the repository on the server instead. */
export const MAX_GRANTS = 500;
export const MAX_PAGES = 10;

/** One page of a list of repositories, in the form that GitHub gives an App and a signed-in person alike. */
export const repositoryPage = z.object({
  repositories: z.array(
    z.object({
      id: z.number(),
      full_name: z.string(),
      default_branch: z.string(),
      private: z.boolean(),
      permissions: z.object({ admin: z.boolean().default(false) }).optional(),
    }),
  ),
});
export const toGrant = (installationId: number, repo: z.infer<typeof repositoryPage>['repositories'][number]): Grant => ({
  githubRepoId: repo.id,
  installationId,
  fullName: repo.full_name,
  defaultBranch: repo.default_branch,
  private: repo.private,
});

export class GitHubClient implements GitHubApi {
  readonly #appId: string;
  readonly #key: string;
  readonly #clock: Clock;
  readonly #base: string;
  readonly #tokens = new Map<string, { token: string; expiresAt: number }>();

  constructor(options: { appId: string; privateKey: string; clock: Clock; baseUrl?: string }) {
    this.#appId = options.appId;
    this.#key = options.privateKey;
    this.#clock = options.clock;
    this.#base = options.baseUrl ?? 'https://api.github.com';
  }

  static fromFile(options: { appId: string; privateKeyFile: string; clock: Clock }): GitHubClient {
    return new GitHubClient({ appId: options.appId, clock: options.clock, privateKey: readFileSync(options.privateKeyFile, 'utf8') });
  }

  /** Finds the App's installation on a repository, and the repository's id, from its name alone. */
  async find(fullName: string): Promise<RepoRef> {
    const json = 'application/vnd.github+json';
    const found = await this.#send('GET', `/repos/${fullName}/installation`, `Bearer ${this.#jwt()}`, undefined, json);
    const { id } = z.object({ id: z.number() }).parse(await found.json());
    const response = await this.#send(
      'POST',
      `/app/installations/${id}/access_tokens`,
      `Bearer ${this.#jwt()}`,
      { repositories: [fullName.split('/')[1]], permissions: { metadata: 'read' } },
      json,
    );
    const { repositories } = z
      .object({ repositories: z.tuple([z.object({ id: z.number(), full_name: z.string() })]) })
      .parse(await response.json());
    return { fullName: repositories[0].full_name, githubRepoId: repositories[0].id, installationId: id };
  }

  async repository(repo: RepoRef): Promise<{ id: number; fullName: string }> {
    const response = await this.#send(
      'GET',
      `/repositories/${repo.githubRepoId}`,
      `Bearer ${await this.#token(repo, { metadata: 'read' })}`,
      undefined,
      'application/vnd.github+json',
    );
    const body = z.object({ id: z.number(), full_name: z.string() }).parse(await response.json());
    return { id: body.id, fullName: body.full_name };
  }

  async run(repo: RepoRef, runId: number): Promise<WorkflowRun> {
    const body = z
      .object({
        id: z.number(),
        path: z.string(),
        event: z.string(),
        head_branch: z.string().nullable(),
        head_sha: z.string(),
        head_repository: z.object({ id: z.number() }).nullable(),
      })
      .parse(await this.#json(repo, { actions: 'read' }, 'GET', `actions/runs/${runId}`));
    return {
      id: body.id,
      // A run's path may carry the ref it was read from, as `file.yml@main`.
      path: body.path.split('@')[0] ?? body.path,
      event: body.event,
      headBranch: body.head_branch,
      headRepositoryId: body.head_repository?.id ?? null,
      headSha: body.head_sha,
    };
  }

  async job(repo: RepoRef, jobId: number): Promise<{ status: string; job: WorkflowJob }> {
    const body = await this.#json(repo, { actions: 'read' }, 'GET', `actions/jobs/${jobId}`);
    return { status: z.object({ status: z.string() }).parse(body).status, job: workflowJob.parse(body) };
  }

  /** The jobs of a run, up to the hundred that one page holds. */
  async runJobs(repo: RepoRef, runId: number): Promise<{ status: string; job: WorkflowJob }[]> {
    const body = z
      .object({ total_count: z.number().max(100), jobs: z.array(z.unknown()) })
      .parse(await this.#json(repo, { actions: 'read' }, 'GET', `actions/runs/${runId}/jobs?per_page=100`));
    return body.jobs.map((job) => ({ status: z.object({ status: z.string() }).parse(job).status, job: workflowJob.parse(job) }));
  }

  /** What a finished job printed. GitHub answers with an address that is good for a short time and is asked without a token. */
  async jobLog(repo: RepoRef, jobId: number): Promise<string> {
    const token = await this.#token(repo, { actions: 'read' });
    const path = `/repos/${repo.fullName}/actions/jobs/${jobId}/logs`;
    const answer = await this.#send('GET', path, `Bearer ${token}`, undefined, 'application/vnd.github+json', 'manual');
    const place = answer.headers.get('location');
    if (place === null) return answer.text();
    let log: Response;
    try {
      log = await fetch(place, { signal: AbortSignal.timeout(30_000), headers: { 'user-agent': 'midstep' } });
    } catch {
      throw new GitHubError(0, null);
    }
    if (!log.ok) throw new GitHubError(log.status, null);
    return log.text();
  }

  /** Every check on a commit, with the App that made it. */
  async checkRuns(repo: RepoRef, sha: string): Promise<{ id: number; name: string; app: string; conclusion: string | null }[]> {
    const body = z
      .object({
        check_runs: z.array(
          z.object({ id: z.number(), name: z.string(), conclusion: z.string().nullable(), app: z.object({ slug: z.string() }).nullable() }),
        ),
      })
      .parse(await this.#json(repo, { checks: 'read' }, 'GET', `commits/${sha}/check-runs?per_page=100`));
    return body.check_runs.map(({ id, name, conclusion, app }) => ({ id, name, conclusion, app: app?.slug ?? '' }));
  }

  async jitConfig(repo: RepoRef, runner: { name: string; labels: readonly string[] }): Promise<{ runnerId: number; encoded: string }> {
    const body = z.object({ runner: z.object({ id: z.number() }), encoded_jit_config: z.string().min(1) }).parse(
      await this.#json(repo, { administration: 'write' }, 'POST', 'actions/runners/generate-jitconfig', {
        name: runner.name,
        runner_group_id: 1,
        labels: runner.labels,
        work_folder: '_work',
      }),
    );
    return { runnerId: body.runner.id, encoded: body.encoded_jit_config };
  }

  /** Whether GitHub still has this runner's registration. Without one, nobody can use the runner's key. */
  async knowsRunner(repo: RepoRef, runnerId: number): Promise<boolean> {
    try {
      await this.#request(repo, { administration: 'read' }, 'GET', `actions/runners/${runnerId}`);
      return true;
    } catch (error) {
      if (error instanceof GitHubError && error.status === 404) return false;
      throw error;
    }
  }

  async removeRunner(repo: RepoRef, runnerId: number): Promise<void> {
    try {
      await this.#request(repo, { administration: 'write' }, 'DELETE', `actions/runners/${runnerId}`);
    } catch (error) {
      // A just-in-time runner removes itself after its one job.
      if (!(error instanceof GitHubError && error.status === 404)) throw error;
    }
  }

  async putCheckRun(repo: RepoRef, checkRunId: number | null, check: CheckRunInput): Promise<number> {
    const body = {
      name: 'Midstep evidence',
      external_id: check.externalId,
      details_url: check.detailsUrl,
      status: 'completed',
      // Neutral, so that this check can never turn a commit red or green. GitHub's own result stands.
      conclusion: 'neutral',
      output: { title: check.title, summary: check.summary },
      actions: check.actions.slice(0, 3),
    };
    const answer =
      checkRunId === null
        ? await this.#json(repo, { checks: 'write' }, 'POST', 'check-runs', { ...body, head_sha: check.headSha })
        : await this.#json(repo, { checks: 'write' }, 'PATCH', `check-runs/${checkRunId}`, body);
    return z.object({ id: z.number() }).parse(answer).id;
  }

  async diff(repo: RepoRef, base: string, head: string): Promise<string> {
    const response = await this.#request(
      repo,
      { contents: 'read' },
      'GET',
      `compare/${base}...${head}`,
      undefined,
      'application/vnd.github.diff',
    );
    const text = await response.text();
    if (text.length > MAX_DIFF) throw new GitHubError(413, null);
    return text;
  }

  async position(repo: RepoRef, base: string, head: string): Promise<Position> {
    const body = await this.#json(repo, { contents: 'read' }, 'GET', `compare/${base}...${encodeURIComponent(head)}`);
    return z.object({ status: z.enum(POSITIONS) }).parse(body).status;
  }

  async commits(repo: RepoRef, branch: string, count: number): Promise<Commit[]> {
    const author = z.object({ name: z.string(), date: z.string() }).nullable();
    const body = z
      .array(z.object({ sha: z.string(), commit: z.object({ message: z.string(), author }) }))
      .parse(await this.#json(repo, { contents: 'read' }, 'GET', `commits?sha=${encodeURIComponent(branch)}&per_page=${count}`));
    return body.map(({ sha, commit }) => ({
      sha,
      message: commit.message.split('\n')[0]!.slice(0, 200),
      author: (commit.author?.name ?? '').slice(0, 100),
      at: commit.author?.date ?? '',
    }));
  }

  async folder(repo: RepoRef, path: string, ref: string): Promise<string[] | null> {
    try {
      const body = await this.#json(repo, { contents: 'read' }, 'GET', `contents/${path}?ref=${encodeURIComponent(ref)}`);
      return z
        .array(z.object({ name: z.string(), type: z.string() }))
        .parse(body)
        .flatMap(({ name, type }) => (type === 'file' ? [name] : []));
    } catch (error) {
      if (error instanceof GitHubError && error.status === 404) return null;
      throw error;
    }
  }

  async file(repo: RepoRef, path: string, ref: string): Promise<string | null> {
    try {
      const where = `contents/${path}?ref=${encodeURIComponent(ref)}`;
      const response = await this.#request(repo, { contents: 'read' }, 'GET', where, undefined, 'application/vnd.github.raw+json');
      const text = await response.text();
      if (text.length > MAX_FILE) throw new GitHubError(413, null);
      return text;
    } catch (error) {
      if (error instanceof GitHubError && error.status === 404) return null;
      throw error;
    }
  }

  async app(): Promise<{ name: string; installUrl: string }> {
    const response = await this.#send('GET', '/app', `Bearer ${this.#jwt()}`, undefined, JSON_TYPE);
    const { name, slug } = z.object({ name: z.string(), slug: z.string().regex(/^[\w.-]+$/) }).parse(await response.json());
    return { name, installUrl: `https://github.com/apps/${slug}/installations/new` };
  }

  async installation(fullName: string): Promise<Installation | null> {
    try {
      const response = await this.#send('GET', `/repos/${fullName}/installation`, `Bearer ${this.#jwt()}`, undefined, JSON_TYPE);
      const body = z
        .object({
          id: z.number(),
          permissions: z.record(z.string(), z.string()),
          events: z.array(z.string()),
          suspended_at: z.string().nullable().optional(),
        })
        .parse(await response.json());
      return { id: body.id, permissions: body.permissions, events: body.events, suspended: body.suspended_at != null };
    } catch (error) {
      if (error instanceof GitHubError && error.status === 404) return null;
      throw error;
    }
  }

  async installed(): Promise<Grant[]> {
    const response = await this.#send('GET', '/app/installations?per_page=100', `Bearer ${this.#jwt()}`, undefined, JSON_TYPE);
    const installations = z
      .array(z.object({ id: z.number(), suspended_at: z.string().nullable().optional() }))
      .parse(await response.json());
    const grants: Grant[] = [];
    for (const { id, suspended_at } of installations) {
      if (suspended_at != null) continue;
      const token = z
        .object({ token: z.string() })
        .parse(
          await (
            await this.#send(
              'POST',
              `/app/installations/${id}/access_tokens`,
              `Bearer ${this.#jwt()}`,
              { permissions: { metadata: 'read' } },
              JSON_TYPE,
            )
          ).json(),
        ).token;
      for (let page = 1; grants.length < MAX_GRANTS && page <= MAX_PAGES; page += 1) {
        const path = `/installation/repositories?per_page=100&page=${page}`;
        const { repositories } = repositoryPage.parse(
          await (await this.#send('GET', path, `Bearer ${token}`, undefined, JSON_TYPE)).json(),
        );
        grants.push(...repositories.map((repo) => toGrant(id, repo)));
        if (repositories.length < 100) break;
      }
    }
    return grants;
  }

  async #json(repo: RepoRef, permissions: Permissions, method: string, path: string, body?: unknown): Promise<unknown> {
    return (await this.#request(repo, permissions, method, path, body)).json();
  }

  async #request(
    repo: RepoRef,
    permissions: Permissions,
    method: string,
    path: string,
    body?: unknown,
    accept = 'application/vnd.github+json',
  ): Promise<Response> {
    const token = await this.#token(repo, permissions);
    return this.#send(method, `/repos/${repo.fullName}/${path}`, `Bearer ${token}`, body, accept);
  }

  /** One token for one repository with only the permissions this call needs. Kept in memory, never written down. */
  async #token(repo: RepoRef, permissions: Permissions): Promise<string> {
    const key = `${repo.installationId}/${repo.githubRepoId}/${JSON.stringify(permissions)}`;
    const cached = this.#tokens.get(key);
    if (cached !== undefined && cached.expiresAt - 60_000 > this.#clock.now()) return cached.token;
    const response = await this.#send(
      'POST',
      `/app/installations/${repo.installationId}/access_tokens`,
      `Bearer ${this.#jwt()}`,
      { repository_ids: [repo.githubRepoId], permissions },
      'application/vnd.github+json',
    );
    const { token, expires_at } = z.object({ token: z.string(), expires_at: z.string() }).parse(await response.json());
    this.#tokens.set(key, { token, expiresAt: Date.parse(expires_at) });
    return token;
  }

  #jwt(): string {
    const now = Math.floor(this.#clock.now() / 1000);
    const part = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
    const unsigned = `${part({ alg: 'RS256', typ: 'JWT' })}.${part({ iat: now - 60, exp: now + 540, iss: this.#appId })}`;
    return `${unsigned}.${createSign('RSA-SHA256').update(unsigned).sign(this.#key, 'base64url')}`;
  }

  async #send(
    method: string,
    path: string,
    authorization: string,
    body: unknown,
    accept: string,
    redirect: 'error' | 'manual' = 'error',
  ): Promise<Response> {
    let response: Response;
    try {
      response = await fetch(this.#base + path, {
        method,
        redirect,
        signal: AbortSignal.timeout(15_000),
        headers: {
          accept,
          authorization,
          'user-agent': 'midstep',
          'x-github-api-version': GITHUB_API_VERSION,
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    } catch {
      throw new GitHubError(0, null);
    }
    if (!response.ok && !(redirect === 'manual' && response.status === 302)) {
      const after = Number(response.headers.get('retry-after'));
      await response.body?.cancel();
      throw new GitHubError(response.status, Number.isFinite(after) && after > 0 ? after * 1000 : null);
    }
    return response;
  }
}

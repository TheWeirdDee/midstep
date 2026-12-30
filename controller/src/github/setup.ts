import type { Finding, GitHubResponse, SetupResponse, WorkflowsResponse } from '@midstep/contract';
import { RUNNER_LABELS, WORKFLOW_FOLDER } from '@midstep/contract/workflow';
import type { User } from '../auth/auth.ts';
import type { Grants } from '../auth/grants.ts';
import type { Db } from '../db/open.ts';
import { AppError, type Clock } from '../domain/core.ts';
import type { RepoRow } from '../domain/rows.ts';
import { PERMISSIONS } from './app-setup.ts';
import { GitHubError, type GitHubApi } from './client.ts';
import type { WorkflowJobEvent } from './webhook.ts';
import { readWorkflow } from './workflow.ts';

/** What each permission is for, in the words of somebody who misses what it gives. */
const FOR: Record<keyof typeof PERMISSIONS, string> = {
  actions: 'so nobody can tell which workflow a job belongs to, and no job is taken',
  administration: 'so no runner can be registered, and no job is taken',
  checks: 'so the commit gets no check with a link to the failed machine',
  contents: 'so the workflow file and source changes cannot be read',
  metadata: 'so the repository cannot be found',
};
const RECENT = 8;
const APP_MS = 10 * 60_000;

/** Everything between a repository on GitHub and its first captured job. It reads and changes nothing. */
export class Setup {
  readonly #d: {
    readonly db: Db;
    readonly clock: Clock;
    readonly github: GitHubApi | null;
    readonly grants: Grants;
    readonly jobMinutes: number;
  };
  #app: { readonly at: number; readonly value: { name: string; installUrl: string } } | null = null;

  constructor(deps: { db: Db; clock: Clock; github: GitHubApi | null; grants: Grants; jobMinutes: number }) {
    this.#d = deps;
  }

  async github(user: User): Promise<GitHubResponse> {
    const { db, grants } = this.#d;
    const [app, granted] = await Promise.all([this.#theApp(), answered(() => grants.of(user))]);
    const connected = db.prepare(
      `SELECT EXISTS (SELECT 1 FROM repo_members m WHERE m.repo_id = r.id AND m.user_id = ?) AS mine FROM repos r WHERE r.github_repo_id = ?`,
    );
    return {
      app,
      repositories: (granted?.repositories ?? [])
        .map(({ githubRepoId, fullName, defaultBranch, private: hidden }) => {
          const row = connected.get(user.id, githubRepoId) as { mine: number } | undefined;
          const state = row === undefined ? ('no' as const) : row.mine === 1 ? ('mine' as const) : ('taken' as const);
          return { githubRepoId, fullName, defaultBranch, private: hidden, connected: state };
        })
        .toSorted((a, b) => a.fullName.localeCompare(b.fullName)),
      readAt: granted === null ? null : new Date(granted.at).toISOString(),
    };
  }

  /** The workflow files on a branch of a repository that this person could connect. */
  async workflows(user: User, githubRepoId: number, branch: string): Promise<WorkflowsResponse> {
    const { github, grants } = this.#d;
    const grant = (await grants.of(user))?.repositories.find((repo) => repo.githubRepoId === githubRepoId);
    if (github === null || grant === undefined) throw notGranted();
    try {
      const files = await github.folder(grant, WORKFLOW_FOLDER.slice(0, -1), branch);
      // A branch without that folder and a branch that is not there get the same answer.
      const branchFound = files !== null || (await github.folder(grant, '', branch)) !== null;
      return { branchFound, files: (files ?? []).filter((name) => /^[A-Za-z0-9_.-]{1,100}\.ya?ml$/.test(name)) };
    } catch (error) {
      throw asAppError(error);
    }
  }

  async of(repo: RepoRow): Promise<Pick<SetupResponse, 'app' | 'workflow' | 'events'>> {
    const [app, workflow] = await Promise.all([answered(() => this.#installation(repo)), answered(() => this.#workflow(repo))]);
    return { app, workflow, events: this.#events(repo) };
  }

  async #theApp(): Promise<GitHubResponse['app']> {
    const { github, clock } = this.#d;
    if (github === null) return null;
    if (this.#app === null || clock.now() - this.#app.at > APP_MS) {
      const value = await answered(() => github.app());
      if (value === null) return this.#app?.value ?? null;
      this.#app = { at: clock.now(), value };
    }
    return this.#app.value;
  }

  async #installation(repo: RepoRow): Promise<SetupResponse['app']> {
    const { github } = this.#d;
    if (github === null) return null;
    const found = await github.installation(repo.full_name);
    const problem = (message: string): Finding => ({ level: 'problem', line: null, message });
    if (found === null) return { findings: [problem('The GitHub App is not installed on this repository.')] };
    if (found.suspended)
      return { findings: [problem('The GitHub App is suspended on this repository. Its owner can resume it on GitHub.')] };
    const findings: Finding[] = [];
    if (found.id !== repo.installation_id)
      findings.push(problem('The GitHub App was installed again since this repository was connected.'));
    for (const [name, needed] of Object.entries(PERMISSIONS) as [keyof typeof PERMISSIONS, string][]) {
      const has = found.permissions[name];
      if (has === undefined || (needed === 'write' && has !== 'write')) {
        findings.push(problem(`The App lacks the permission “${name}: ${needed}”, ${FOR[name]}.`));
      }
    }
    if (!found.events.includes('workflow_job'))
      findings.push(problem('The App does not get the event “Workflow job”, so it never hears of a job.'));
    if (!found.events.includes('check_run')) {
      findings.push({
        level: 'note',
        line: null,
        message: 'The App does not get the event “Check run”, so the buttons on the check do nothing.',
      });
    }
    return { findings };
  }

  async #workflow(repo: RepoRow): Promise<SetupResponse['workflow']> {
    const { github, jobMinutes } = this.#d;
    if (github === null || repo.installation_id === null) return null;
    const branch = repo.trusted_ref.replace(/^refs\/heads\//, '');
    const ref = { fullName: repo.full_name, githubRepoId: repo.github_repo_id, installationId: repo.installation_id };
    const text = await github.file(ref, repo.trusted_workflow, branch);
    if (text === null) return { found: false, findings: [], jobs: [] };
    return { found: true, ...readWorkflow(text, { branch, jobMinutes }) };
  }

  /** The last events about jobs that ask for our runners. One for another runner is not news here. */
  #events(repo: RepoRow): SetupResponse['events'] {
    const rows = this.#d.db
      .prepare(
        `SELECT state, outcome, payload_json, received_at FROM webhook_deliveries
         WHERE event = 'workflow_job' AND json_extract(payload_json, '$.repository.id') = ? AND COALESCE(outcome, '') NOT IN ('labels', 'waiting')
         ORDER BY received_at DESC, rowid DESC LIMIT 100`,
      )
      .all(repo.github_repo_id) as { state: string; outcome: string | null; payload_json: string; received_at: number }[];
    return rows
      .flatMap(({ state, outcome, payload_json, received_at }): SetupResponse['events'] => {
        const { action, workflow_job: job } = JSON.parse(payload_json) as WorkflowJobEvent;
        const labels = job.labels.map((label) => label.toLowerCase());
        if (!RUNNER_LABELS.every((label) => labels.includes(label))) return [];
        const evicted = outcome?.startsWith('evicted:') === true;
        const refused = evicted || state === 'ignored' || state === 'failed';
        return [
          {
            at: new Date(received_at).toISOString(),
            job: job.name.slice(0, 200),
            action,
            outcome: state === 'received' ? 'waiting' : refused ? 'refused' : 'taken',
            reason: refused ? (evicted ? outcome.slice(8) : outcome) : null,
          },
        ];
      })
      .slice(0, RECENT);
  }
}

export const notGranted = (): AppError =>
  new AppError(
    403,
    'not_granted',
    'GitHub does not list this repository as one that you administer and that has the App. Install the App on it, then read the list again.',
  );

/** GitHub’s answer, or null when it gave none that helps. The page says so in that place and shows the rest. */
async function answered<T>(ask: () => Promise<T>): Promise<T | null> {
  try {
    return await ask();
  } catch (error) {
    if (error instanceof GitHubError) return null;
    throw error;
  }
}

export function asAppError(error: unknown): unknown {
  if (!(error instanceof GitHubError)) return error;
  if (error.retryable) return new AppError(503, 'github_unavailable', 'GitHub is not answering. Try again.', true);
  return new AppError(409, 'github_refused', 'GitHub did not let the App read this. Look at the App’s permissions on the repository.');
}

import type { CaptureMode, EnrollRequest, GitHubResponse, RepoView, WorkflowsResponse } from '@midstep/contract';
import { NEW_WORKFLOW, WORKFLOW_FOLDER } from '@midstep/contract/workflow';
import { useEffect, useState, type ReactNode } from 'react';
import { Link, useNavigate } from 'react-router';
import { send, useAction, useLoad } from '../api.ts';
import { brief } from '../format.ts';
import { useOwner } from '../session.tsx';
import { Loading, Page, Problem } from '../ui.tsx';
import { BRANCH, Field, Keeping, NewWorkflow } from './fields.tsx';

type Offered = GitHubResponse['repositories'][number];
/** In the list of files, for one that is not there yet. No workflow can have this name. */
const NEW = '';

export default function Connect() {
  const { me } = useOwner();
  const { data, error, loading, reload } = useLoad<GitHubResponse>('/api/github');
  const [chosen, setChosen] = useState<number | null>(null);
  const free = data?.repositories.filter((repo) => repo.connected === 'no') ?? [];
  // With only one there is nothing to choose.
  const repo = free.find(({ githubRepoId }) => githubRepoId === chosen) ?? (free.length === 1 ? free[0]! : null);
  return (
    <Page title="Connect a repository" above={<Link to="/app/repositories">Repositories</Link>}>
      {loading && <Loading what="what GitHub lists" />}
      {error !== null && <Problem error={error} retry={reload} />}
      {data !== null && (
        <ol className="stages">
          <Stage name="Install the GitHub App">
            {data.app === null ? (
              <p className="notice bad">
                The GitHub App of this installation cannot be reached. Either there is none yet, or GitHub is not answering.{' '}
                <a href="/docs/github-app">Set one up</a>
              </p>
            ) : (
              <>
                <p>
                  Choose “Only select repositories” on GitHub, and pick a repository that you administer and whose job uses no secrets. The
                  App can register runners there, write checks, and read code and workflow runs. It cannot change your code.{' '}
                  <a href="/docs/github-app">What each permission is for</a>
                </p>
                <a className="button" href={data.app.installUrl} rel="noreferrer">
                  Install {data.app.name} on GitHub
                </a>
              </>
            )}
          </Stage>
          <Stage name="Choose a repository">
            <List offered={data} chosen={repo} choose={setChosen} reload={reload} asks={me.user.kind === 'github'} />
          </Stage>
          {repo !== null && <Choose key={repo.githubRepoId} repo={repo} />}
        </ol>
      )}
    </Page>
  );
}

const Stage = ({ name, children }: { name: string; children: ReactNode }) => (
  <li>
    <h2>{name}</h2>
    {children}
  </li>
);

const TAKEN = { no: '', mine: ' (connected already)', taken: ' (connected by somebody else)' } as const;

function List({
  offered,
  chosen,
  choose,
  reload,
  asks,
}: {
  offered: GitHubResponse;
  chosen: Offered | null;
  choose: (id: number) => void;
  reload: () => void;
  /** GitHub tells it to whoever signs in there. For a local operator the App itself is asked, each time. */
  asks: boolean;
}) {
  const { repositories, readAt } = offered;
  const again = asks ? (
    <a href="/auth/github/start?to=connect">Read the list again</a>
  ) : (
    <button type="button" onClick={reload}>
      Read the list again
    </button>
  );
  if (readAt === null) {
    return (
      <div className="notice">
        <p>GitHub’s list is not known here. It is read when you sign in, and kept only until the controller restarts.</p>
        <p>{again}</p>
      </div>
    );
  }
  return (
    <>
      {repositories.length === 0 ? (
        <p className="notice">
          GitHub lists no repository that you administer and that has the App. Install it on one, then read the list again.
        </p>
      ) : (
        <Field label="Repository" hint="Only those that you administer and that have the App.">
          {(ids) => (
            <select {...ids} value={chosen?.githubRepoId ?? ''} onChange={(event) => choose(Number(event.target.value))}>
              <option value="" disabled>
                Choose one
              </option>
              {repositories.map((repo) => (
                <option key={repo.githubRepoId} value={repo.githubRepoId} disabled={repo.connected !== 'no'}>
                  {repo.fullName}
                  {repo.private ? ', private' : ''}
                  {TAKEN[repo.connected]}
                </option>
              ))}
            </select>
          )}
        </Field>
      )}
      <p className="muted">
        As of {brief(readAt)}. {again}
      </p>
    </>
  );
}

/** A value once nobody has changed it for a moment, so that GitHub is not asked about every letter. */
function useSettled(value: string): string {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const timer = window.setTimeout(() => setSettled(value), 500);
    return () => window.clearTimeout(timer);
  }, [value]);
  return settled;
}

function Choose({ repo }: { repo: Offered }) {
  const { me } = useOwner();
  const navigate = useNavigate();
  const { busy, error, run } = useAction();
  const [branch, setBranch] = useState(repo.defaultBranch);
  const [picked, setPicked] = useState<string | null>(null);
  const [mode, setMode] = useState<CaptureMode>('rolling');
  const [hours, setHours] = useState('24');
  const [noSecrets, setNoSecrets] = useState(false);
  const asked = useSettled(branch.trim());
  const valid = new RegExp(`^${BRANCH}$`).test(asked);
  const files = useLoad<WorkflowsResponse>(
    valid ? `/api/github/repositories/${repo.githubRepoId}/workflows?${new URLSearchParams({ branch: asked })}` : null,
  );
  const known = files.data?.files ?? [];
  const file = picked !== null && (picked === NEW || known.includes(picked)) ? picked : (known[0] ?? NEW);
  const name = file !== NEW ? file : known.includes(NEW_WORKFLOW) ? 'midstep-2.yml' : NEW_WORKFLOW;
  const ready = files.data?.branchFound === true && asked === branch.trim();
  return (
    <>
      <Stage name="Choose its workflow">
        <Field label="Branch" hint="Jobs from any other branch are refused.">
          {(ids) => (
            <input
              {...ids}
              value={branch}
              onChange={(event) => setBranch(event.target.value)}
              required
              pattern={BRANCH}
              autoComplete="off"
              spellCheck={false}
            />
          )}
        </Field>
        {files.loading && <Loading what="its workflow files" />}
        {files.error !== null && <Problem error={files.error} retry={files.reload} />}
        {files.data?.branchFound === false && (
          <p className="notice bad" role="status">
            GitHub knows no branch “{asked}” in this repository, or the branch is empty.
          </p>
        )}
        {files.data?.branchFound === true && (
          <>
            <Field label="Workflow file" hint={`In ${WORKFLOW_FOLDER} on this branch. Jobs from any other file are refused.`}>
              {(ids) => (
                <select {...ids} value={file} onChange={(event) => setPicked(event.target.value)}>
                  {known.map((each) => (
                    <option key={each} value={each}>
                      {each}
                    </option>
                  ))}
                  <option value={NEW}>A new file for Midstep</option>
                </select>
              )}
            </Field>
            {file === NEW ? (
              <NewWorkflow fullName={repo.fullName} branch={asked} file={name} />
            ) : (
              <p className="muted">
                After connecting, Midstep reads this file and says what is missing for its jobs to be taken and covered.
              </p>
            )}
          </>
        )}
      </Stage>
      <Stage name="Connect it">
        <form
          onSubmit={(event) => {
            event.preventDefault();
            run(async () => {
              const body: EnrollRequest = {
                githubRepoId: repo.githubRepoId,
                trustedRef: `refs/heads/${asked}`,
                trustedWorkflow: `${WORKFLOW_FOLDER}${name}`,
                captureMode: mode,
                retentionHours: Number(hours),
                confirmsNoSecrets: true,
              };
              const added = await send<RepoView>(me.csrfToken, 'POST', '/api/repos', body);
              await navigate(`/app/repositories/${added.id}`);
            });
          }}
        >
          <Keeping {...{ mode, setMode, hours, setHours }} />
          <label className="check">
            <input type="checkbox" checked={noSecrets} onChange={(event) => setNoSecrets(event.target.checked)} required />
            <span>This job uses no secrets. A point keeps everything in the machine’s memory, a secret included.</span>
          </label>
          {error !== null && <Problem error={error} />}
          <button type="submit" className="first" disabled={busy || !ready}>
            {busy ? 'Connecting…' : `Connect ${repo.fullName}`}
          </button>
        </form>
      </Stage>
    </>
  );
}

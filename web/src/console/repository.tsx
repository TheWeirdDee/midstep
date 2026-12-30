import type { RepoView, SetupResponse, UpdateRepoRequest } from '@midstep/contract';
import { WORKFLOW_FOLDER, workflowUrl } from '@midstep/contract/workflow';
import { useState, type ReactNode } from 'react';
import { Link, useParams } from 'react-router';
import { send, useAction, useLoad } from '../api.ts';
import { brief, reason } from '../format.ts';
import { useOwner } from '../session.tsx';
import { captured, Confirm, Loading, Mark, Page, Problem, State, Table } from '../ui.tsx';
import { BRANCH, branchOf, Field, FILE, fileOf, Findings, Keeping, NewWorkflow, Standing, why } from './fields.tsx';

/** One connected repository: what is between it and its next captured job, and what is trusted of it. */
export default function Repository() {
  const { id } = useParams();
  const { me } = useOwner();
  const { data, error, loading, reload } = useLoad<SetupResponse>(`/api/repos/${id}/setup`, () => 15_000);
  const { busy, error: failed, run } = useAction();
  const above = <Link to="/app/repositories">Repositories</Link>;
  if (data === null) {
    return (
      <Page title="Repository" above={above}>
        {loading && <Loading what="how it is set up" />}
        {error !== null && <Problem error={error} retry={reload} />}
      </Page>
    );
  }
  const { repo } = data;
  return (
    <Page
      title={repo.fullName}
      above={above}
      lead={
        <span role="status">
          <Standing repo={repo} /> {why(repo)}
        </span>
      }
      actions={
        <button
          type="button"
          disabled={busy}
          onClick={() =>
            run(async () => {
              await send(me.csrfToken, 'POST', `/api/repos/${repo.id}/check`);
              reload();
            })
          }
        >
          {busy ? 'Asking GitHub…' : 'Check again'}
        </button>
      }
    >
      {error !== null && <Problem error={error} retry={reload} />}
      {failed !== null && <Problem error={failed} />}
      <div className="halves">
        <div>
          <SetUp setup={data} />
          <Events items={data.events} />
        </div>
        <aside aria-label="Settings">
          {/* A new version means that the form starts again from what the server has. */}
          <Policy key={repo.policyVersion} repo={repo} reload={reload} />
        </aside>
      </div>
    </Page>
  );
}

/** One thing that has to be right, with what GitHub said about it. */
function Item({ name, mark, children }: { name: string; mark: ReactNode; children?: ReactNode }) {
  return (
    <li>
      <h3>{name}</h3>
      {mark}
      <div>{children}</div>
    </li>
  );
}
const UNKNOWN = <Mark tone="off">Not known</Mark>;
const problems = (findings: readonly { level: string }[]) => findings.some(({ level }) => level === 'problem');

function SetUp({ setup: { repo, app, workflow, lastJob } }: { setup: SetupResponse }) {
  const branch = branchOf(repo);
  const file = workflowUrl(repo.fullName, branch, repo.trustedWorkflow);
  const start = `https://github.com/${repo.fullName}/actions/workflows/${fileOf(repo)}`;
  return (
    <section aria-labelledby="setup">
      <h2 id="setup">From a push to a captured job</h2>
      <ul className="setup">
        <Item
          name="GitHub App"
          mark={app === null ? UNKNOWN : problems(app.findings) ? <Mark tone="bad">To fix</Mark> : <Mark tone="good">In order</Mark>}
        >
          {app === null ? (
            <p className="muted">GitHub could not be asked just now.</p>
          ) : app.findings.length === 0 ? (
            <p className="muted">It is installed, with the permissions and events that it needs.</p>
          ) : (
            <Findings items={app.findings} />
          )}
        </Item>
        <Item
          name="Workflow file"
          mark={
            workflow === null ? (
              UNKNOWN
            ) : !workflow.found ? (
              <Mark tone="bad">Not there</Mark>
            ) : problems(workflow.findings) ? (
              <Mark tone="bad">To fix</Mark>
            ) : (
              <Mark tone="good">In order</Mark>
            )
          }
        >
          {workflow === null ? (
            <p className="muted">GitHub could not be asked just now.</p>
          ) : !workflow.found ? (
            <>
              <p>
                There is no <span className="mono">{fileOf(repo)}</span> on the branch <span className="mono">{branch}</span>. This one
                meets every condition:
              </p>
              <NewWorkflow fullName={repo.fullName} branch={branch} file={fileOf(repo)} />
            </>
          ) : (
            <>
              <p>
                <a className="mono" href={file} rel="noreferrer">
                  {fileOf(repo)}
                </a>{' '}
                on <span className="mono">{branch}</span>
              </p>
              {workflow.jobs.length > 0 && (
                <ul className="covers" aria-label="Its jobs for Midstep">
                  {workflow.jobs.map((job) => (
                    <li key={job.name}>
                      <strong>{job.name}</strong>: {job.covered} of {job.steps} steps covered
                    </li>
                  ))}
                </ul>
              )}
              <Findings items={workflow.findings} line={(n) => `${file}?plain=1#L${n}`} />
            </>
          )}
        </Item>
        <Item name="Last job" mark={lastJob === null ? <Mark tone="off">None yet</Mark> : <State of="job" is={lastJob.state} />}>
          {lastJob === null ? (
            <p>
              Nothing has run yet.{' '}
              <a href={start} rel="noreferrer">
                Start the workflow on GitHub
              </a>{' '}
              <span className="muted">Its job then appears here and under Runs.</span>
            </p>
          ) : (
            <p>
              <Link to={`/app/runs/${lastJob.id}`}>{lastJob.name}</Link>{' '}
              <span className="muted">
                {brief(lastJob.queuedAt)} · {captured(lastJob.effectiveMode, lastJob.coveredSteps, true)}
              </span>
            </p>
          )}
        </Item>
      </ul>
    </section>
  );
}

const ACTIONS: Record<string, string> = { queued: 'Queued', in_progress: 'Started', completed: 'Ended' };
const OUTCOMES = { taken: ['good', 'Taken'], refused: ['bad', 'Refused'], waiting: ['busy', 'Being worked on'] } as const;

function Events({ items }: { items: SetupResponse['events'] }) {
  return (
    <section aria-labelledby="events">
      <h2 id="events">What GitHub reported last</h2>
      {items.length === 0 ? (
        <p className="muted">
          Nothing about a job for Midstep. If you have started one, look at its <code>runs-on</code> line, and at the App’s “Recent
          deliveries” on GitHub.
        </p>
      ) : (
        <Table name="Events from GitHub" head={['Time', 'Job', 'What', 'Here']}>
          {items.map((event, index) => (
            <tr key={index}>
              <td className="num">{brief(event.at)}</td>
              <th scope="row">{event.job}</th>
              <td>{ACTIONS[event.action] ?? event.action}</td>
              <td>
                <Mark tone={OUTCOMES[event.outcome][0]}>{OUTCOMES[event.outcome][1]}</Mark>
                {event.reason !== null && <span className="muted">{reason(event.reason)}</span>}
              </td>
            </tr>
          ))}
        </Table>
      )}
    </section>
  );
}

function Policy({ repo, reload }: { repo: RepoView; reload: () => void }) {
  const { me } = useOwner();
  const { busy, error, run } = useAction();
  const [branch, setBranch] = useState(branchOf(repo));
  const [file, setFile] = useState(fileOf(repo));
  const [mode, setMode] = useState(repo.captureMode);
  const [hours, setHours] = useState(String(repo.retentionHours));
  const off = repo.eligibilityReason === 'turned_off';
  const save = (active: boolean, more: Partial<UpdateRepoRequest> = {}) =>
    run(async () => {
      const body: UpdateRepoRequest = {
        active,
        trustedRef: repo.trustedRef,
        trustedWorkflow: repo.trustedWorkflow,
        captureMode: repo.captureMode,
        retentionHours: repo.retentionHours,
        policyVersion: repo.policyVersion,
        ...more,
      };
      await send(me.csrfToken, 'PATCH', `/api/repos/${repo.id}`, body);
      reload();
    });
  const changed =
    branch.trim() !== branchOf(repo) || file.trim() !== fileOf(repo) || mode !== repo.captureMode || hours !== String(repo.retentionHours);
  return (
    <>
      <h2 id="policy">What is trusted and kept</h2>
      <form
        aria-labelledby="policy"
        onSubmit={(event) => {
          event.preventDefault();
          save(!off, {
            trustedRef: `refs/heads/${branch.trim()}`,
            trustedWorkflow: `${WORKFLOW_FOLDER}${file.trim()}`,
            captureMode: mode,
            retentionHours: Number(hours),
          });
        }}
      >
        <Field label="Branch" hint="Jobs from any other branch are refused.">
          {(ids) => (
            <input
              {...ids}
              value={branch}
              onChange={(event) => setBranch(event.target.value)}
              required
              pattern={BRANCH}
              spellCheck={false}
            />
          )}
        </Field>
        <Field label="Workflow file" hint={`In ${WORKFLOW_FOLDER}`}>
          {(ids) => (
            <input {...ids} value={file} onChange={(event) => setFile(event.target.value)} required pattern={FILE} spellCheck={false} />
          )}
        </Field>
        <Keeping {...{ mode, setMode, hours, setHours }} />
        {error !== null && <Problem error={error} {...(error.code === 'policy_changed' ? { retry: reload } : {})} />}
        <button type="submit" className="first" disabled={busy || !changed}>
          {busy ? 'Saving…' : 'Save'}
        </button>
      </form>
      <section aria-labelledby="switch">
        <h2 id="switch">{off ? 'Turned off' : 'Turn it off'}</h2>
        <p className="muted">
          {off
            ? 'Its jobs are refused. Everything that was recorded is still here.'
            : 'Its jobs are refused from then on. Points and records stay. To take the App away as well, do so on GitHub.'}
        </p>
        {off ? (
          <button type="button" disabled={busy} onClick={() => save(true)}>
            {busy ? 'Asking GitHub…' : 'Take jobs again'}
          </button>
        ) : (
          <Confirm
            label="Stop taking its jobs"
            question="Refuse every new job of this repository?"
            yes="Refuse them"
            no="Keep taking them"
            busy={busy}
            onYes={() => save(false)}
          />
        )}
      </section>
    </>
  );
}

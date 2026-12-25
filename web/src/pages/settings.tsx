import type { JobsResponse, ReposResponse, RepoView } from '@midstep/contract';
import { useState } from 'react';
import { send, useAction, useLoad } from '../api.ts';
import { eligibility, EnrollForm, Field, ModeSelect } from '../enroll.tsx';
import { useOwner } from '../session.tsx';
import { Loading, Page, Problem } from '../ui.tsx';
import { Room } from './app.tsx';

export default function Settings() {
  const repos = useLoad<ReposResponse>('/api/repos');
  const jobs = useLoad<JobsResponse>('/api/jobs');
  return (
    <Page title="Settings" tab="Settings">
      <section aria-labelledby="repositories">
        <h2 id="repositories">Repositories</h2>
        {repos.loading && <Loading what="the repositories" />}
        {repos.error !== null && <Problem error={repos.error} retry={repos.reload} />}
        {repos.data?.repos.length === 0 && <p className="notice">No repository has been added yet.</p>}
        {/* A new policy version means the form starts again from what the server has. */}
        {repos.data?.repos.map((repo) => (
          <Policy key={`${repo.id}-${repo.policyVersion}`} repo={repo} reload={repos.reload} />
        ))}
      </section>
      <section aria-labelledby="add">
        <h2 id="add">Add a repository</h2>
        <EnrollForm onDone={repos.reload} />
      </section>
      <section aria-labelledby="limits">
        <h2 id="limits">Limits</h2>
        <p>
          Set in the controller’s environment, so that this page cannot raise them. Copies have no network, and there is no setting for it.
        </p>
        {jobs.error !== null && <Problem error={jobs.error} retry={jobs.reload} />}
        {jobs.data !== null && <Room limits={jobs.data.limits} />}
        {jobs.data?.limits.provisional === true && (
          <p className="muted">These are cautious starting values. Nobody has measured yet what the server really holds.</p>
        )}
      </section>
    </Page>
  );
}

function Policy({ repo, reload }: { repo: RepoView; reload: () => void }) {
  const { me } = useOwner();
  const { busy, error, run } = useAction();
  const [mode, setMode] = useState(repo.captureMode);
  const [hours, setHours] = useState(String(repo.retentionHours));
  const changed = mode !== repo.captureMode || hours !== String(repo.retentionHours);
  return (
    <form
      className="policy"
      aria-label={repo.fullName}
      onSubmit={(event) => {
        event.preventDefault();
        run(async () => {
          await send(me.csrfToken, 'PATCH', `/api/repos/${repo.id}`, {
            captureMode: mode,
            retentionHours: Number(hours),
            policyVersion: repo.policyVersion,
          });
          reload();
        });
      }}
    >
      <h3>{repo.fullName}</h3>
      <dl className="facts">
        <div>
          <dt>State</dt>
          <dd>{eligibility(repo)}</dd>
        </div>
        <div>
          <dt>Branch</dt>
          <dd className="mono">{repo.trustedRef.replace('refs/heads/', '')}</dd>
        </div>
        <div>
          <dt>Workflow</dt>
          <dd className="mono">{repo.trustedWorkflow}</dd>
        </div>
      </dl>
      <Field label="Capture" hint="For jobs that start from now on.">
        {(ids) => <ModeSelect {...ids} value={mode} onChange={setMode} />}
      </Field>
      <Field label="Keep points for" hint="Hours, 1 to 72, from the end of the job. For jobs that end from now on.">
        {(ids) => (
          <input {...ids} type="number" min={1} max={72} required value={hours} onChange={(event) => setHours(event.target.value)} />
        )}
      </Field>
      {error !== null && <Problem error={error} {...(error.code === 'policy_changed' ? { retry: reload } : {})} />}
      <button type="submit" disabled={busy || !changed}>
        {busy ? 'Saving…' : 'Save'}
      </button>
    </form>
  );
}
